import { CARE_TYPES } from '../hosts/host-profile-policy.js';
import { prisma } from '../lib/prisma.js';

export function findPublicCareProvider(id) {
    return prisma.provider.findFirst({
        where: { id, providerType: { in: CARE_TYPES }, status: 'active', validationStatus: 'approved' },
        select: {
            id: true,
            providerType: true,
            name: true,
            urlPicture: true,
            serviceCity: true,
            serviceNeighborhoods: true,
            administersMedication: true,
            petWalkerDetail: { select: { durationWalk: true } },
            services: { where: { active: true }, orderBy: { id: 'asc' }, take: 1, select: { id: true, price: true } },
        },
    });
}
