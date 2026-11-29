import { AppError } from '../lib/app-error.js';

// Regras do perfil, sem HTTP. O /me (canContract) e a guarda da contratação (TSK-05) usam a mesma regra.

// Campos exigidos para o perfil do Tutor ficar complete (PBI-002). Espera user.tutor.address carregado.
export function missingFields(user) {
    const tutor = user.tutor;
    return [
        ['cpf', tutor?.cpf],
        ['birthDate', tutor?.birthDate],
        ['phone', tutor?.phone],
        ['address', tutor?.address],
        ['emergencyContact', tutor?.emergencyContactName && tutor?.emergencyContactPhone],
    ]
        .filter(([, value]) => !value)
        .map(([field]) => field);
}

// birthDate e today no formato YYYY-MM-DD: comparar as strings já compara as datas.
// shortcut: today padrão em UTC (perto da meia-noite pode adiantar o aniversário em 3h no Brasil), aceitável para a regra dos 18 anos.
export function isAdult(birthDate, today = new Date().toISOString().slice(0, 10)) {
    const [year, month, day] = birthDate.split('-');
    return `${Number(year) + 18}-${month}-${day}` <= today;
}

// Motivo do bloqueio da contratação (TSK-05 #263), ou null se pode contratar. Conta restrita vem antes do perfil.
// pending não bloqueia: todo USER novo nasce assim, com o e-mail já confirmado pelo Auth.
export function contractDenial(user) {
    // Estados restritos da conta (DA-01, #413). O código de cada estado no login é da #582
    if (['suspended', 'banned', 'inactive'].includes(user.status)) {
        return new AppError('Conta suspensa, banida ou inativa', 403, 'ACCOUNT_RESTRICTED');
    }
    if (user.profileStatus !== 'complete') {
        return new AppError('Complete seu perfil antes de contratar um serviço.', 403, 'PROFILE_INCOMPLETE');
    }
    return null;
}

export function canContract(user) {
    return !contractDenial(user);
}

// Camada de service: quem cria a contratação chama isto, para a regra valer mesmo sem o middleware.
export function assertCanContract(user) {
    const denial = contractDenial(user);
    if (denial) throw denial;
}
