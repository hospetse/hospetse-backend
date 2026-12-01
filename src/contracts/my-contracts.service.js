import { prisma } from '../lib/prisma.js';
import { publicFileUrl } from '../lib/storage.js';
import { localStamp } from '../providers/care-availability.service.js';
import { CONTRACT_STATUS_LABELS, CONTRACT_TYPES } from './contract-status.js';

export async function listMyContractsService(tutor, { page, pageSize }) {
    const [contracts, reservations, requests] = await prisma.$transaction([
        prisma.$queryRaw`
            WITH contracts AS (
                SELECT id, status, start_date, end_date, total_value, pet_id, service_id, created_date, false AS care_request
                FROM reservations WHERE tutor_id = ${tutor.id}::uuid
                UNION ALL
                SELECT id, status, starts_at, ends_at, total_value, pet_id, service_id, created_at, true
                FROM service_requests WHERE tutor_id = ${tutor.id}::uuid
            )
            SELECT c.*, p.pet_name, pr.id AS provider_id, pr.name AS provider_name, pr.provider_type, pr.url_picture,
                -- Hotel tem endereço; Pet Sitter e Pet Walker têm só a cidade onde atendem
                COALESCE(a.city, pr.service_city) AS provider_city
            FROM contracts c
            JOIN pets p ON p.id = c.pet_id
            JOIN services s ON s.id = c.service_id
            JOIN providers pr ON pr.id = s.provider_id
            LEFT JOIN addresses a ON a.id = pr.address_id
            ORDER BY c.created_date DESC, c.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        prisma.reservation.count({ where: { tutorId: tutor.id } }),
        prisma.serviceRequest.count({ where: { tutorId: tutor.id } }),
    ], { isolationLevel: 'RepeatableRead' });
    return { items: await Promise.all(contracts.map(toItem)), page, pageSize, total: reservations + requests };
}

async function toItem(row) {
    const dateText = (date) => date ? (row.care_request ? localStamp(date) : date.toISOString()).slice(0, 10) : null;
    return {
        id: row.id,
        type: CONTRACT_TYPES[row.provider_type],
        status: row.status,
        statusLabel: CONTRACT_STATUS_LABELS[row.status],
        // Foto é enfeite do card: storage fora do ar não pode derrubar a lista inteira
        provider: { id: row.provider_id, name: row.provider_name, city: row.provider_city, pictureUrl: await publicFileUrl(row.url_picture).catch(() => null) },
        pet: { id: row.pet_id, name: row.pet_name },
        startDate: dateText(row.start_date),
        endDate: dateText(row.end_date),
        totalValue: Number(row.total_value),
    };
}
