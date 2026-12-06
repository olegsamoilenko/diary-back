import { UsersService } from './users.service';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

describe('Atomic registration write', () => {
  let service: UsersService;
  let query: any;
  const guest = { id: 10, uuid: 'owned-guest', email: null } as any;
  beforeEach(() => {
    query = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => ({ affected: 1 })),
    };
    service = Object.assign(Object.create(UsersService.prototype), {
      usersRepository: { createQueryBuilder: () => query },
      findById: jest.fn(async () => guest),
    });
  });
  it('only updates the same still-unregistered guest, preserving its id', async () => {
    await expect(
      service.updateRegistrationGuest(guest, { email: 'new@example.com' }),
    ).resolves.toBe(guest);
    expect(query.where).toHaveBeenCalledWith('id = :id AND uuid = :uuid', {
      id: 10,
      uuid: 'owned-guest',
    });
    expect(query.andWhere).toHaveBeenCalledWith(
      '"isRegistered" = false AND "emailVerified" = false',
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      '"oauthProvider" IS NULL AND "oauthProviderId" IS NULL',
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      'email IS NOT DISTINCT FROM :email',
      { email: null },
    );
    expect(query.set).toHaveBeenCalledWith({ email: 'new@example.com' });
  });
  it('confirms only the verified pending address without overwriting unrelated account fields', async () => {
    const user = {
      ...guest,
      email: 'old@example.test',
      newEmail: 'new@example.test',
      password: 'verified-credential',
    };
    const update = jest.fn(async () => ({ affected: 1 }));
    const next = jest.fn();
    Object.assign(service, {
      usersRepository: { update },
      settingsChanges: { next },
    });
    await expect(service.confirmChangedEmail(user)).resolves.toMatchObject({
      email: user.newEmail,
      newEmail: null,
      emailVerified: true,
    });
    expect(update).toHaveBeenCalledWith(
      {
        id: guest.id,
        email: user.email,
        newEmail: user.newEmail,
        password: user.password,
      },
      { email: user.newEmail, newEmail: null, emailVerified: true },
    );
    expect(next).toHaveBeenCalledWith(guest.id);
    update.mockResolvedValueOnce({ affected: 0 });
    await expect(service.confirmChangedEmail(user)).rejects.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a concurrently registered or replaced profile', async () => {
    query.execute.mockResolvedValue({ affected: 0 });
    await expect(
      service.updateRegistrationGuest(guest, { email: 'new@example.com' }),
    ).rejects.toMatchObject({
      response: { code: 'REGISTRATION_ACCOUNT_ALREADY_REGISTERED' },
    });
    expect(service.findById).not.toHaveBeenCalled();
  });
});
