import Stripe from 'stripe';
import { AppError } from '../lib/app-error.js';

// O padrão do SDK é esperar 80 s: o App desistiria antes. Curto, e o reenvio com a mesma chave recupera o resultado
const DEFAULT_TIMEOUT_MS = 10000;

// Status do PaymentIntent no Stripe → status da nossa transação. O que não está aqui (processing, requires_action) fica pending
const STATUS = { succeeded: 'approved', requires_payment_method: 'rejected', canceled: 'rejected' };
// Status do Refund no Stripe → status da transação de estorno (#590). pending e requires_action ficam pending
export const REFUND_STATUS = { succeeded: 'approved', failed: 'rejected', canceled: 'rejected' };

// Stripe em modo de teste (ADR-016). Único arquivo que importa o SDK: o resto usa getPaymentGateway().
export class StripeGateway {
    // client só nos testes, para não usar a rede
    constructor(env = process.env, client) {
        this.webhookSecret = env.STRIPE_WEBHOOK_SECRET;
        if (client) {
            this.client = client;
            return;
        }
        if (!env.STRIPE_SECRET_KEY) throw unavailable('configuração ausente');
        this.client = new Stripe(env.STRIPE_SECRET_KEY, {
            timeout: Number(env.STRIPE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
            // Repete falha de rede com a mesma chave de idempotência: o Stripe não cobra duas vezes
            maxNetworkRetries: 2,
        });
    }

    // Cria e confirma o PaymentIntent numa chamada só. Devolve { gatewayId, status, failureCode }, nunca dado do cartão.
    async createPayment({ amountCents, currency = 'brl', paymentMethodToken, idempotencyKey, metadata }) {
        try {
            const intent = await this.client.paymentIntents.create(
                {
                    amount: amountCents,
                    currency,
                    payment_method: paymentMethodToken,
                    // Os métodos aceitos vêm do Dashboard (o Stripe aposentou payment_method_types). Sem redirecionamento:
                    // o back-end confirma direto, e um método que exige sair do App não tem para onde voltar
                    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
                    confirm: true,
                    metadata,
                },
                { idempotencyKey },
            );
            return {
                gatewayId: intent.id,
                status: STATUS[intent.status] ?? 'pending',
                failureCode: intent.last_payment_error?.code ?? null,
            };
        } catch (error) {
            // Recusa do cartão é resposta de negócio, não falha: o PaymentIntent existe e fica registrado como recusado
            if (error.type === 'StripeCardError') {
                return { gatewayId: error.payment_intent?.id ?? null, status: 'rejected', failureCode: error.code ?? 'card_declined' };
            }
            throw unavailable(error.type);
        }
    }

    // Estorno integral ou parcial de um PaymentIntent aprovado (#590). A mesma chave de idempotência nunca estorna duas
    // vezes: o Stripe devolve o refund já criado. Devolve { gatewayId, status, failureCode }.
    async createRefund({ paymentIntentId, amountCents, idempotencyKey, metadata }) {
        try {
            const refund = await this.client.refunds.create({ payment_intent: paymentIntentId, amount: amountCents, metadata }, { idempotencyKey });
            return { gatewayId: refund.id, status: REFUND_STATUS[refund.status] ?? 'pending', failureCode: refund.failure_reason ?? null };
        } catch (error) {
            // Pedido recusado pelo Stripe (ex.: valor acima do disponível para estorno): resposta de negócio, sem refund criado
            if (error.type === 'StripeInvalidRequestError') return { gatewayId: null, status: 'rejected', failureCode: error.code ?? 'invalid_request' };
            throw unavailable(error.type);
        }
    }

    // Confere a assinatura do webhook (#528) sobre o corpo bruto. Assinatura inválida ou antiga (replay) vira 400.
    parseWebhook(rawBody, signature) {
        try {
            return this.client.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
        } catch (error) {
            console.log(`stripe webhook: ${error.type ?? error.name}`);
            throw new AppError('Assinatura do webhook inválida', 400, 'WEBHOOK_SIGNATURE_INVALID');
        }
    }
}

// O log leva só o tipo do erro: a mensagem do Stripe pode trazer dados da requisição
function unavailable(type) {
    console.log(`stripe: ${type ?? 'erro desconhecido'}`);
    return new AppError('Pagamento indisponível no momento. Tente de novo', 503, 'PAYMENT_GATEWAY_UNAVAILABLE');
}
