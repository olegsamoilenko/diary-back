import { describe, expect, it, jest } from '@jest/globals';
import { ForbiddenException } from '@nestjs/common';
import { JournalDevicesController } from './journal-devices.controller';
import { proofHash } from './journal-device-access';

describe('Android journal self-disconnect', () => {
  const proof = 'x'.repeat(43);
  const req = { user: { id: 7, deviceId: 'tablet' } };
  const update = jest.fn<() => Promise<{ affected: number }>>();
  const query = jest.fn<() => Promise<{ primary_device: string }[]>>();
  const manager = {
    query,
    getRepository: () => ({ findOneOrFail: async () => ({}), update }),
  };
  const controller = new JournalDevicesController(
    {
      transaction: (fn: (m: typeof manager) => Promise<void>) => fn(manager),
    } as never,
    { requireMobileSession: jest.fn() } as never,
    {} as never,
  );

  it('forbids the primary from abandoning the diary', async () => {
    query.mockResolvedValueOnce([{ primary_device: 'tablet' }]);
    await expect(controller.leave(req, { proof })).rejects.toThrow(
      ForbiddenException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('only clears the authenticated member with the matching proof', async () => {
    query.mockResolvedValue([{ primary_device: 'phone' }]);
    update
      .mockResolvedValueOnce({ affected: 0 })
      .mockResolvedValueOnce({ affected: 1 });
    await expect(controller.leave(req, { proof })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(controller.leave(req, { proof, target: 8 })).resolves.toEqual({
      disconnected: true,
    });
    expect(update).toHaveBeenLastCalledWith(
      {
        userId: 7,
        deviceId: 'tablet',
        pairingKind: 'android',
        journalProofHash: proofHash(proof),
      },
      { pairingKind: null, journalProofHash: null, journalLabel: null },
    );
  });
});
