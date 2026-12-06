import type { User } from './entities/user.entity';

type ProfileFields = Pick<
  User,
  'id' | 'name' | 'email' | 'emailVerified' | 'isRegistered' | 'oauthProvider'
>;

export function accountProfile(user: ProfileFields) {
  return {
    id: user.id,
    name: user.name,
    email: user.emailVerified ? user.email : null,
    emailVerified: user.emailVerified,
    isRegistered: user.isRegistered,
    oauthProvider: user.oauthProvider ?? null,
  };
}
