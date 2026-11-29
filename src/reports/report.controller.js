import { AppError } from '../lib/app-error.js';
import { parseReportBody } from './report-policy.js';
import { createReportService } from './report.service.js';

// POST /api/v1/reports (HSP-PBI-023-TSK-03 #581). Ordem no app.js: JWT do usuário → leitura do JSON → este controller.
// Qualquer usuário autenticado denuncia. A resposta é só para o denunciante e não traz dados do denunciado nem do
// processo de análise; o denunciado nunca recebe nada desta rota (RNF-PRI-05).
export async function createReportController(req, res) {
    try {
        const { details, data } = parseReportBody(req.body);
        if (details.length) return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Payload inválido', details });

        const { report, occurrence } = await createReportService(req.user, data);
        return res.status(201).json({
            id: report.id,
            targetType: report.targetType,
            targetId: report.targetId,
            reason: report.reason,
            // O denunciante só sabe que a denúncia está em análise e até quando
            status: occurrence.status,
            analysisDueAt: occurrence.dueAt,
            createdAt: report.createdAt,
        });
    } catch (error) {
        if (error instanceof AppError) {
            return res.status(error.statusCode).json({ code: error.code, message: error.message, details: error.details });
        }
        console.log(error.message);
        return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Erro inesperado' });
    }
}
