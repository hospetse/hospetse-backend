import { publicFileUrl } from '../lib/storage.js';
import { findPublicCareProvider } from './care-details.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = { code: 'NOT_FOUND', message: 'Prestador não encontrado' };

export async function careDetailsController(req, res) {
    if (!UUID.test(req.params.id)) return res.status(404).json(notFound);

    const provider = await findPublicCareProvider(req.params.id);
    if (!provider) return res.status(404).json(notFound);

    const [service] = provider.services;
    return res.status(200).json({
        id: provider.id,
        providerType: provider.providerType,
        name: provider.name,
        pictureUrl: await publicFileUrl(provider.urlPicture),
        serviceCity: provider.serviceCity,
        serviceNeighborhoods: provider.serviceNeighborhoods,
        serviceId: service?.id ?? null,
        price: service ? Number(service.price) : null,
        administersMedication: provider.administersMedication === true,
        durationWalk: provider.providerType === 'pet_walker' ? provider.petWalkerDetail?.durationWalk ?? null : null,
    });
}
