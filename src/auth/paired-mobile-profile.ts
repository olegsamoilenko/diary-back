import type { User } from '../users/entities/user.entity';

export function pairedMobileProfile(user: User) {
  return {
    id: user.id,
    uuid: user.uuid,
    hash: user.hash,
    name: user.name,
    role: user.role,
    email: user.email,
    isRegistered: user.isRegistered,
    isLogged: user.isLogged,
    emailVerified: user.emailVerified,
    usesWithoutSubscription: user.usesWithoutSubscription,
    oauthProvider: user.oauthProvider,
  };
}
