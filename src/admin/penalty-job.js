import { endExpiredSuspensionsService } from './penalties.service.js';

// A cada 5 min: a conta fica no máximo 5 min a mais suspensa depois do fim (#415)
export const PENALTY_JOB_INTERVAL_MS = 5 * 60 * 1000;

// Rotina do fim automático, dentro do próprio processo da API (iniciada no index.js, nunca nos testes).
// shortcut: setInterval no processo da API; com muitas instâncias ou rotinas novas, trocar por um agendador (cron do Railway ou fila)
export function startPenaltyJob(intervalMs = PENALTY_JOB_INTERVAL_MS) {
    const run = () => endExpiredSuspensionsService().catch((error) => console.log(`fim automático de penalidades: ${error.message}`));
    run();
    // unref: a rotina não segura o processo vivo no desligamento
    return setInterval(run, intervalMs).unref();
}
