import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';

export type ActiveUserDataT = {
  id: number;
  uuid: string;
  name: string;
  email: string;
  deviceId?: string;
  accountProfile?: ReturnType<
    typeof import('../../users/account-profile').accountProfile
  >;
};
export const ActiveUserData = createParamDecorator(
  (field: keyof ActiveUserDataT | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest<Request>();

    const user = request.user as ActiveUserDataT | undefined;

    if (!user) return undefined;
    return field ? user[field] : user;
  },
);
